import chalk from "chalk";
import { piiMaskedLine, type PromptType, type SSEEvent } from "@rye/shared";
import { answerLivePrompt, streamChat, type ChatRequest } from "./agent.js";
import { linkLine, messageUrl, ReplyFilter, toolLinks, type LinkItem, type ReplyPiece } from "./links.js";

/** Where links to the web app point, and how wide the terminal is (for tables). */
export interface LinkOptions {
  /** The web app's address (`/health`'s `web_url`); without it, what can't be drawn is only named. */
  webUrl?: string;
  columns?: number;
}

/**
 * Turning `POST /chat/` events into terminal output, and the exchange around one message: a question or approval is
 * answered and sent as the next message, the tool-round pause is continued with `continue: true`, exactly as the web
 * app does (App.tsx `answerPrompt`, Continue). Kept apart from the command so tests drive it with a stub server.
 */

export interface Prompt {
  type: PromptType;
  question: string;
  options: string[];
  multiSelect: boolean;
  /** PII mode: the tool will get tokens, or real values because the user trusted its server in this chat. */
  pii?: "tokens" | "real";
  /** A subagent's live approval: the run goes on while it waits, and the answer goes to `POST /chat/approvals/:id`. */
  live?: { id: string; subagent?: { id: string; task: string } };
}

/** The line a prompt is asked with: who asks (a subagent and its task), the question, and PII mode's shield word. */
export function promptLine(prompt: Prompt): string {
  const who = prompt.live?.subagent ? `Subagent ${prompt.live.subagent.id} (${oneLine(prompt.live.subagent.task, 60)}) asks: ` : "";
  const shield = prompt.pii === "real" ? " [real values]" : prompt.pii === "tokens" ? " [tokens]" : "";
  return `${who}${prompt.question}${shield}`;
}

function promptOf(ev: SSEEvent): Prompt | null {
  if (!ev.question) return null;
  return {
    type: ev.prompt_type ?? "text",
    question: ev.question,
    options: ev.options ?? [],
    multiSelect: ev.multi_select === true,
    ...(ev.prompt_pii ? { pii: ev.prompt_pii } : {}),
    ...(ev.live && ev.prompt_id ? { live: { id: ev.prompt_id, ...(ev.prompt_subagent ? { subagent: ev.prompt_subagent } : {}) } } : {}),
  };
}

/** What the renderer hands back while a request streams: a live prompt to ask, or one the server closed. */
export interface LiveHooks {
  ask(prompt: Prompt): void;
  closed(promptId: string, why: string | undefined): void;
}

/** The options of a tool-permission prompt (agent-core mcp/approval.ts, tools/mcp-manager.ts; web utils/approval.ts). */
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

/** An approval rather than the agent's question: only the listed options make sense as answers. */
export function isApproval(prompt: Prompt): boolean {
  return (
    prompt.type === "choice" &&
    prompt.options.length > 0 &&
    prompt.options.every((o) => APPROVAL_OPTIONS.has(o)) &&
    (prompt.options.includes("Deny") || prompt.options.includes("Add MCP server"))
  );
}

/** A tool's title when the server didn't give one: agent-core tools/titles.ts `fromName`, roughly. */
export function fallbackTitle(name: string): string {
  const base = (/^mcp__.+?__(.+)$/.exec(name)?.[1] ?? name).replace(/_tool$/, "");
  const words = base.split(/[_\-\s]+|(?<=[a-z])(?=[A-Z])/).filter(Boolean).map((w) => w.toLowerCase());
  if (words.length === 0) return name;
  return [words[0][0].toUpperCase() + words[0].slice(1), ...words.slice(1)].join(" ");
}

const ASK_USER = "ask_user_tool";
/** Argument keys that best say what a call is about, in order; otherwise the first short string argument. */
const GIST_KEYS = ["sql", "query", "pattern", "path", "file_path", "command", "url", "name", "key", "title", "id", "task"];

function oneLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export function argsGist(args: Record<string, unknown> | undefined, max = 80): string {
  if (!args) return "";
  for (const key of GIST_KEYS) {
    const v = args[key];
    if (typeof v === "string" && v.trim()) return oneLine(v, max);
    if (typeof v === "number") return String(v);
  }
  const first = Object.values(args).find((v) => typeof v === "string" && v.trim());
  return typeof first === "string" ? oneLine(first, max) : "";
}

/** The first meaningful line of a tool's output, and how many more there are. */
export function resultGist(content: string | undefined, max = 100): { text: string; failed: boolean } {
  const lines = (content ?? "").split("\n").map((l) => l.trim()).filter((l) => l && !/^\[rye:[a-z-]+:[^\]]+\]$/.test(l));
  if (lines.length === 0) return { text: "no output", failed: false };
  const failed = /^(error\b|failed\b|✗)/i.test(lines[0]);
  const more = lines.length > 1 ? ` (+${lines.length - 1} line${lines.length === 2 ? "" : "s"})` : "";
  return { text: oneLine(lines[0], max) + more, failed };
}

function compact(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n);
}

export interface RequestOutcome {
  sessionId?: string;
  /** The chat a saved turn was written into (`session`'s `chat_id`). */
  chatId?: string;
  /** The web address of the latest thing linked (a chart, a file…), else of the latest reply. */
  lastLink?: string;
  prompt?: Prompt;
  pause?: { message: string; rounds?: number };
  error?: string;
  /** `done` or `error` arrived. */
  finished: boolean;
  /** The user stopped it (Ctrl+C). */
  stopped: boolean;
}

/** Writes one request's events. `out` gets every character; `busy` (optional) shows what is being waited on. */
export class ChatRenderer {
  private speaker = "Rye";
  private labelShown = false;
  private midLine = false;
  private titles = new Map<string, string>();
  private running: string[] = [];
  private usage = { input: 0, output: 0, cost: 0, model: "" };
  private piiLine = "";
  readonly outcome: RequestOutcome = { finished: false, stopped: false };
  /** Where the reply being written sits in its chat (a saved turn's `message_index`). */
  private messageIndex?: number;
  private readonly filter: ReplyFilter;

  constructor(
    private readonly write: (s: string) => void,
    private readonly toolTitles: Map<string, string>,
    private readonly busy: (text: string | null) => void = () => {},
    private readonly live?: LiveHooks,
    private readonly links: LinkOptions = {},
  ) {
    this.filter = new ReplyFilter(links.columns ?? 100);
  }

  /** The web address of the reply being written, when it is in a chat and the web app's address is known. */
  private replyUrl(): string | null {
    if (!this.links.webUrl || !this.outcome.chatId) return null;
    return messageUrl(this.links.webUrl, this.outcome.chatId, this.messageIndex);
  }

  private pieces(pieces: ReplyPiece[]): void {
    for (const p of pieces) {
      if ("text" in p) this.out(p.text);
      else this.link(p.link);
    }
  }

  private link(item: LinkItem): void {
    const url = this.replyUrl();
    if (url) this.outcome.lastLink = url;
    this.note(linkLine(item, url));
  }

  /** The reply's text is over for now (a step, the reply's end): whatever the filter holds goes out. */
  private endText(): void {
    this.pieces(this.filter.end());
  }

  private out(s: string): void {
    this.busy(null);
    if (!s) return;
    this.write(s);
    this.midLine = !s.endsWith("\n");
  }

  private newline(): void {
    if (this.midLine) this.out("\n");
  }

  private label(inline: boolean): void {
    if (this.labelShown) return;
    this.labelShown = true;
    this.newline();
    this.out(chalk.bold.blue(`${this.speaker}:`) + (inline ? " " : "\n"));
  }

  private note(text: string, color: (s: string) => string = chalk.dim): void {
    this.newline();
    this.out(color(text) + "\n");
  }

  private title(name: string): string {
    return this.titles.get(name) ?? this.toolTitles.get(name) ?? fallbackTitle(name);
  }

  handle(ev: SSEEvent): void {
    switch (ev.type) {
      case "session":
        if (ev.session_id) this.outcome.sessionId = ev.session_id;
        if (ev.chat_id) this.outcome.chatId = ev.chat_id;
        if (typeof ev.message_index === "number") this.messageIndex = ev.message_index;
        break;
      case "agent":
      case "agent_turn_start": {
        if (ev.type === "agent_turn_start") {
          this.endText();
          if (typeof ev.message_index === "number") this.messageIndex = ev.message_index;
        }
        const name = ev.name ?? ev.slug ?? "Agent";
        this.speaker = ev.slug ? `${name} (@${ev.slug})` : name;
        if (ev.type === "agent_turn_start") {
          this.newline();
          this.labelShown = false;
        }
        const why = ev.routed === "auto" ? "routed automatically" : ev.routed === "handoff" ? "handed over" : ev.routed === "follow-up" ? "follow-up" : "";
        if (why) this.note(`↳ ${this.speaker} answers (${why})`);
        break;
      }
      case "iter_start":
        this.endText();
        this.newline();
        this.busy("Thinking…");
        break;
      case "token":
        if (!ev.content) break;
        this.label(true);
        this.pieces(this.filter.push(ev.content));
        break;
      case "tool_pending":
        this.endText();
        if (ev.name && ev.title) this.titles.set(ev.name, ev.title);
        if (ev.name && ev.name !== ASK_USER) this.busy(`${this.title(ev.name)}…`);
        break;
      case "tool_start": {
        this.endText();
        if (!ev.name || ev.name === ASK_USER) break;
        this.running.push(ev.name);
        this.label(false);
        this.newline();
        const gist = argsGist(ev.args);
        this.out(`  ${chalk.cyan("●")} ${this.title(ev.name)}${gist ? chalk.dim(` · ${gist}`) : ""}\n`);
        this.busy(`${this.title(ev.name)}…`);
        break;
      }
      case "tool_result": {
        if (!ev.name || ev.name === ASK_USER) break;
        const many = this.running.length > 1;
        const at = this.running.indexOf(ev.name);
        if (at >= 0) this.running.splice(at, 1);
        const { text, failed } = resultGist(ev.content);
        const who = many ? `${this.title(ev.name)}: ` : "";
        this.newline();
        this.out(failed ? chalk.red(`    ✗ ${who}${text}\n`) : chalk.dim(`    ↳ ${who}${text}\n`));
        // A file the agent wrote, a stored result: there is more to see in the web app.
        for (const item of toolLinks(ev.content)) {
          const url = this.replyUrl();
          if (url) this.outcome.lastLink = url;
          this.out(chalk.dim(`    ${linkLine(item, url)}\n`));
        }
        this.busy(this.running.length > 0 ? `${this.title(this.running[0])}…` : "Thinking…");
        break;
      }
      case "subagent": {
        const s = ev.subagent;
        if (!s) break;
        if (s.phase === "start") this.note(`  ◦ Subagent ${s.id}: ${oneLine(s.task, 70)}${s.model ? ` (${s.model})` : ""}`);
        else if (s.phase === "done") this.note(`  ◦ Subagent ${s.id} finished`);
        else if (s.phase === "error") this.note(`  ◦ Subagent ${s.id} failed: ${oneLine(s.content ?? "", 80)}`, chalk.red);
        break;
      }
      case "goal": {
        const g = ev.goal;
        if (g === undefined) break;
        if (g === null) this.note("◎ Goal cleared");
        else if (g.status === "met") this.note(`✓ Goal met: ${oneLine(g.condition, 80)}`, chalk.green);
        else if (g.status === "stopped") this.note(`◎ Goal stopped${g.lastReason ? `: ${oneLine(g.lastReason, 100)}` : ""}`, chalk.yellow);
        else this.note(`◎ Goal: ${oneLine(g.condition, 80)}${g.rounds > 0 ? ` · ${g.rounds} of ${g.maxRounds} extra rounds` : ""}${g.lastReason ? ` · ${oneLine(g.lastReason, 80)}` : ""}`);
        break;
      }
      case "usage":
        this.usage.input += ev.input_tokens ?? 0;
        this.usage.output += ev.output_tokens ?? 0;
        this.usage.cost += ev.cost_usd ?? 0;
        if (ev.model) this.usage.model = ev.model;
        break;
      case "pii":
        if (ev.pii && !ev.pii.local) {
          const line = piiMaskedLine(ev.pii);
          if (line) this.piiLine = `PII mode: ${line}`;
        }
        break;
      case "tool_pick":
        if (ev.content) this.note(`Tools picked by keyword: ${ev.content}`);
        break;
      case "env_changed":
        this.note(`Environment is now ${ev.env_name ?? ev.env_key}`);
        break;
      case "sop_draft":
        this.note(`Proposed changes to the SOP "${ev.title ?? ev.sop_id}": review them in the web app.`);
        break;
      case "prompt": {
        if (!ev.live) this.endText();
        const prompt = promptOf(ev);
        if (!prompt) break;
        // A live prompt (a subagent's approval) doesn't end the run: it is asked while the reply goes on.
        if (prompt.live) {
          this.newline();
          if (this.live) this.live.ask(prompt);
          else this.note(`? ${promptLine(prompt)} (answer it in the web app)`, chalk.yellow);
          break;
        }
        this.outcome.prompt = prompt;
        break;
      }
      case "prompt_closed":
        if (ev.prompt_id) this.live?.closed(ev.prompt_id, ev.content);
        break;
      case "pause":
        this.endText();
        this.outcome.pause = { message: ev.content ?? "Paused at the tool-round limit.", rounds: ev.rounds };
        break;
      case "reply_done":
        // This reply is finished; another agent may still follow up before the stream's `done`.
        this.endText();
        this.newline();
        this.labelShown = false;
        this.busy("…");
        break;
      case "done":
        this.endText();
        if (ev.session_id) this.outcome.sessionId = ev.session_id;
        this.outcome.finished = true;
        break;
      case "error":
        this.endText();
        this.outcome.finished = true;
        this.outcome.error = ev.error ?? "Unknown error";
        this.note(`Error: ${this.outcome.error}`, chalk.red);
        break;
      default:
        // iter_summary, code_status: nothing to show in a terminal.
        break;
    }
  }

  /** Ends the request's output: a newline, and a dim line with the model, tokens and PII mode's count. */
  finish(): RequestOutcome {
    this.endText();
    this.busy(null);
    this.newline();
    this.outcome.lastLink ??= this.replyUrl() ?? undefined;
    const parts: string[] = [];
    if (this.usage.input || this.usage.output) {
      parts.push(
        `${this.usage.model ? `${this.usage.model} · ` : ""}${compact(this.usage.input)} in, ${compact(this.usage.output)} out${this.usage.cost > 0 ? ` · $${this.usage.cost.toFixed(4)}` : ""}`,
      );
    }
    if (this.piiLine) parts.push(this.piiLine);
    if (parts.length) this.out(chalk.dim(parts.join(" · ")) + "\n");
    return this.outcome;
  }

  stopped(): void {
    this.outcome.stopped = true;
    this.note("Stopped.", chalk.yellow);
  }

  failed(err: unknown): void {
    this.outcome.error = err instanceof Error ? err.message : String(err);
    this.note(`Error: ${this.outcome.error}`, chalk.red);
  }
}

export interface ChatIO {
  write(s: string): void;
  /** Links to the web app for what the terminal can't draw. */
  links?: LinkOptions;
  busy?(text: string | null): void;
  /**
   * The answer to send, or null to leave the question open (the next message then answers it). A live prompt is
   * asked with `signal`, aborted when the server closes it (`prompt_closed`) or the run ends: then null.
   */
  answer(prompt: Prompt, signal?: AbortSignal): Promise<string | null>;
  /** Whether to continue after the tool-round pause. */
  continueAfterPause(pause: { message: string; rounds?: number }): Promise<boolean>;
  /** Called while a request streams with a function that stops it; returns the unsubscribe. */
  onInterrupt?(stop: () => void): () => void;
}

export interface ExchangeResult {
  sessionId?: string;
  /** The chat the exchange was saved into (a new one when none was named). */
  chatId?: string;
  /** The web address of the latest thing linked, else of the latest reply (`/open`). */
  lastLink?: string;
  error?: string;
  stopped: boolean;
  /** A question left unanswered, or a pause not continued. */
  waiting?: "question" | "pause";
}

/** Posts a live prompt's answer; false when it was no longer waiting (404 `not_waiting`). */
export type PostLiveAnswer = (promptId: string, sessionId: string | undefined, answer: string) => Promise<boolean>;

/**
 * Live prompts (a subagent's approval) asked while the reply streams on. While one is on screen, the reply's output
 * is held and written out once it is answered, so the question and the streaming text never interleave. One at a
 * time, in order; the server closing one (`prompt_closed`) takes it off screen with a dim line.
 */
class LiveAsker implements LiveHooks {
  private held: string[] | null = null;
  private queue: Prompt[] = [];
  private current: { id: string; controller: AbortController; why?: string } | null = null;
  private running: Promise<void> = Promise.resolve();
  sessionId?: string;

  constructor(
    private readonly io: ChatIO,
    private readonly post: PostLiveAnswer,
  ) {}

  /** The reply's output, held while a question is up. */
  write = (s: string): void => {
    if (this.held) this.held.push(s);
    else this.io.write(s);
  };

  busy = (text: string | null): void => {
    if (!this.held) this.io.busy?.(text);
  };

  ask(prompt: Prompt): void {
    this.queue.push(prompt);
    if (!this.current) this.running = this.next();
  }

  closed(promptId: string, why: string | undefined): void {
    if (this.current?.id === promptId) {
      this.current.why = why;
      this.current.controller.abort();
      return;
    }
    const at = this.queue.findIndex((p) => p.live?.id === promptId);
    if (at >= 0) {
      const [p] = this.queue.splice(at, 1);
      this.write(chalk.dim(`Closed: ${promptLine(p)}${why ? ` (${why})` : ""}\n`));
    }
  }

  private async next(): Promise<void> {
    while (this.queue.length) {
      const prompt = this.queue.shift()!;
      const controller = new AbortController();
      this.current = { id: prompt.live!.id, controller };
      this.held ??= [];
      this.io.busy?.(null);
      let line: string;
      try {
        const answer = await this.io.answer(prompt, controller.signal);
        // An answer given just as it closed is still sent: the server says whether it was waiting.
        if (answer === null && controller.signal.aborted) {
          const why = this.current.why;
          line = chalk.dim(`The question was closed${why ? `: ${why}` : ""}.`);
        } else if (answer === null) {
          line = chalk.dim("Left unanswered: the subagent's call is refused when its time runs out.");
        } else {
          const ok = await this.post(prompt.live!.id, this.sessionId, answer).catch(() => false);
          line = ok ? chalk.dim(`↳ ${answer}`) : chalk.dim("That question was no longer waiting.");
        }
      } catch (err) {
        line = chalk.red(`Couldn't answer: ${err instanceof Error ? err.message : String(err)}`);
      }
      this.io.write(`${line}\n`);
      this.current = null;
    }
    const held = this.held ?? [];
    this.held = null;
    for (const s of held) this.io.write(s);
  }

  /** The request ended: questions still up are closed (the run is over), and held output is written. */
  async settle(): Promise<void> {
    for (const p of this.queue.splice(0)) this.io.write(chalk.dim(`Closed: ${promptLine(p)} (the run ended)\n`));
    if (this.current) {
      this.current.why ??= "the run ended";
      this.current.controller.abort();
    }
    await this.running;
  }
}

/** The request fields a whole exchange keeps: the next message (an answer, Continue) goes to the same place. */
function kept(first: ChatRequest): Partial<ChatRequest> {
  return {
    ...(first.model ? { model: first.model } : {}),
    ...(first.env ? { env: first.env } : {}),
    ...(first.chat_id ? { chat_id: first.chat_id } : {}),
    ...(first.save ? { save: true as const } : {}),
  };
}

/**
 * Sends `first`, then keeps the exchange going while the server waits on the user: answers to questions and
 * approvals go back as the next message in the same session, a pause goes on with `continue: true`. A subagent's
 * live approval is asked while the reply streams (`LiveAsker`).
 */
export async function runExchange(
  first: ChatRequest,
  io: ChatIO,
  toolTitles: Map<string, string>,
  stream: typeof streamChat = streamChat,
  post: PostLiveAnswer = answerLivePrompt,
): Promise<ExchangeResult> {
  const keep = kept(first);
  let body: ChatRequest = first;
  let sessionId = first.session_id;
  let chatId = first.chat_id;
  let lastLink: string | undefined;
  while (true) {
    const live = new LiveAsker(io, post);
    live.sessionId = sessionId;
    const r = new ChatRenderer(live.write, toolTitles, live.busy, live, io.links);
    const controller = new AbortController();
    const unsubscribe = io.onInterrupt?.(() => controller.abort()) ?? (() => {});
    io.busy?.("Thinking…");
    try {
      for await (const ev of stream(body, controller.signal)) {
        if (ev.type === "session" && ev.session_id) live.sessionId = ev.session_id;
        r.handle(ev);
      }
    } catch (err) {
      if (controller.signal.aborted) r.stopped();
      else r.failed(err);
    } finally {
      unsubscribe();
    }
    await live.settle();
    const o = r.finish();
    sessionId = o.sessionId ?? sessionId;
    // A new chat made by the first request: the answers and Continue that follow go into it.
    if (o.chatId && !chatId) {
      chatId = o.chatId;
      if (keep.save) keep.chat_id = chatId;
    }
    lastLink = o.lastLink ?? lastLink;
    const where = { sessionId, ...(chatId ? { chatId } : {}), ...(lastLink ? { lastLink } : {}) };
    if (o.stopped) return { ...where, stopped: true };
    if (!o.finished && !o.error) {
      io.write(chalk.yellow("The reply stream closed before it finished (did the server restart?).\n"));
    }
    if (o.error && !o.prompt && !o.pause) return { ...where, error: o.error, stopped: false };
    if (o.prompt) {
      const answer = await io.answer(o.prompt);
      if (answer === null) {
        io.write(chalk.dim("The question is still open: your next message answers it.\n"));
        return { ...where, stopped: false, waiting: "question" };
      }
      body = { message: answer, session_id: sessionId, ...keep };
      continue;
    }
    if (o.pause) {
      if (await io.continueAfterPause(o.pause)) {
        body = { continue: true, session_id: sessionId, ...keep };
        continue;
      }
      io.write(chalk.dim('Paused. Type "continue" (or /continue) to pick it up again.\n'));
      return { ...where, stopped: false, waiting: "pause" };
    }
    return { ...where, stopped: false, ...(o.error ? { error: o.error } : {}) };
  }
}

/**
 * `rye chat --json`'s events (docs/design/cli.md §8, decided §11.6): a small set the CLI promises to keep, one JSON
 * object a line. Mapped from the server's events here and nowhere else, so the server's vocabulary can change.
 *
 *   session     {session_id, chat_id?}         chat_id: the chat in the list the turn is saved into
 *   speaker     {name, agent?}                 who writes the next reply (an agent's slug in `agent`)
 *   text        {text}                         a piece of the reply as it streams
 *   step        {tool, title, args}            a tool call about to run
 *   step_result {tool, title, ok, output}      what it returned (output cut at 4,000 characters)
 *   question    {question, options, approval, multi}
 *   paused      {message, rounds?}             the tool-round limit
 *   reply       {speaker, agent?, text}        a finished reply, whole
 *   usage       {model?, input_tokens, output_tokens, cost_usd?}
 *   done        {session_id?, waiting?}        "question" or "paused" when it ended waiting on you
 *   error       {message}
 */
export type JsonChatEvent =
  | { type: "session"; session_id: string; chat_id?: string }
  | { type: "speaker"; name: string; agent?: string }
  | { type: "text"; text: string }
  | { type: "step"; tool: string; title: string; args: Record<string, unknown> }
  | { type: "step_result"; tool: string; title: string; ok: boolean; output: string }
  | { type: "question"; question: string; options: string[]; approval: boolean; multi: boolean; pii?: "tokens" | "real" }
  | { type: "paused"; message: string; rounds?: number }
  | { type: "reply"; speaker: string; agent?: string; text: string }
  | { type: "usage"; model?: string; input_tokens: number; output_tokens: number; cost_usd?: number }
  | { type: "done"; session_id?: string; waiting?: "question" | "paused" }
  | { type: "error"; message: string };

const JSON_OUTPUT_CHARS = 4000;

export class JsonEvents {
  private speaker = { name: "Rye" } as { name: string; agent?: string };
  private text = "";
  private sessionId?: string;
  private chatId?: string;
  private waiting?: "question" | "paused";
  ended: "done" | "error" | null = null;

  constructor(private readonly toolTitles: Map<string, string> = new Map()) {}

  private title(name: string): string {
    return this.toolTitles.get(name) ?? fallbackTitle(name);
  }

  private flush(): JsonChatEvent[] {
    if (!this.text.trim()) return [];
    const reply: JsonChatEvent = { type: "reply", speaker: this.speaker.name, ...(this.speaker.agent ? { agent: this.speaker.agent } : {}), text: this.text };
    this.text = "";
    return [reply];
  }

  map(ev: SSEEvent): JsonChatEvent[] {
    switch (ev.type) {
      case "session":
        if (!ev.session_id || ev.session_id === this.sessionId) return [];
        this.sessionId = ev.session_id;
        if (ev.chat_id) this.chatId = ev.chat_id;
        return [{ type: "session", session_id: ev.session_id, ...(ev.chat_id ? { chat_id: ev.chat_id } : {}) }];
      case "agent":
      case "agent_turn_start": {
        const out = this.flush();
        this.speaker = { name: ev.name ?? ev.slug ?? "Agent", ...(ev.slug ? { agent: ev.slug } : {}) };
        return [...out, { type: "speaker", ...this.speaker }];
      }
      case "token":
        if (!ev.content) return [];
        this.text += ev.content;
        return [{ type: "text", text: ev.content }];
      case "tool_start":
        if (!ev.name || ev.name === ASK_USER) return [];
        // What the model wrote before a call is narration (the web app shows it under the step), not the reply.
        this.text = "";
        return [{ type: "step", tool: ev.name, title: this.title(ev.name), args: ev.args ?? {} }];
      case "tool_result": {
        if (!ev.name || ev.name === ASK_USER) return [];
        const output = ev.content ?? "";
        return [
          {
            type: "step_result",
            tool: ev.name,
            title: this.title(ev.name),
            ok: !(ev.is_error || resultGist(output).failed),
            output: output.length > JSON_OUTPUT_CHARS ? `${output.slice(0, JSON_OUTPUT_CHARS)}…` : output,
          },
        ];
      }
      case "prompt": {
        if (ev.live || !ev.question) return [];
        const prompt = promptOf(ev)!;
        this.waiting = "question";
        const options = prompt.type === "yesno" ? ["Yes", "No"] : prompt.options;
        return [{ type: "question", question: prompt.question, options, approval: isApproval(prompt), multi: prompt.multiSelect, ...(prompt.pii ? { pii: prompt.pii } : {}) }];
      }
      case "pause":
        this.waiting = "paused";
        return [{ type: "paused", message: ev.content ?? "Paused at the tool-round limit.", ...(ev.rounds ? { rounds: ev.rounds } : {}) }];
      case "reply_done":
        return this.flush();
      case "usage":
        return [
          {
            type: "usage",
            ...(ev.model ? { model: ev.model } : {}),
            input_tokens: ev.input_tokens ?? 0,
            output_tokens: ev.output_tokens ?? 0,
            ...(typeof ev.cost_usd === "number" ? { cost_usd: ev.cost_usd } : {}),
          },
        ];
      case "done":
        this.ended = "done";
        if (ev.session_id) this.sessionId = ev.session_id;
        return [...this.flush(), { type: "done", ...(this.sessionId ? { session_id: this.sessionId } : {}), ...(this.waiting ? { waiting: this.waiting } : {}) }];
      case "error":
        this.ended = "error";
        return [...this.flush(), { type: "error", message: ev.error ?? "Unknown error" }];
      default:
        return [];
    }
  }

  /** The stream closed without `done` or `error`. */
  closed(): JsonChatEvent[] {
    return [...this.flush(), { type: "error", message: "The reply stream closed before it finished." }];
  }

  get state(): { sessionId?: string; chatId?: string; waiting?: "question" | "paused" } {
    return { sessionId: this.sessionId, chatId: this.chatId, waiting: this.waiting };
  }
}
