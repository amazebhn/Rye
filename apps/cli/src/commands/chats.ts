import { Command } from "commander";
import chalk from "chalk";
import type { PromptType, RunMessage } from "@rye/shared";
import { apiJson, fetchToolTitles } from "../agent.js";
import { action, ago, printJson } from "../output.js";
import { argsGist, fallbackTitle, resultGist } from "../render.js";

/**
 * `rye chats`: the web app's chat list, read-only (docs/design/cli.md §3.3). `rye chat --chat` continues one.
 */

export interface ChatSummary {
  id: string;
  title: string;
  sessionId: string;
  updatedAt: number;
  messageCount: number;
  pendingPrompt?: { id?: string; type: PromptType; question: string; options?: string[]; multiSelect?: boolean; pii?: "tokens" | "real" };
  unread?: boolean;
  agentId?: string;
  kind?: string;
}

export interface ChatRecord extends Omit<ChatSummary, "messageCount"> {
  messages: Array<RunMessage & { attachments?: Array<{ name: string }> }>;
}

/**
 * The chat `rye chat --chat <ref>` (or `--last`, no ref) continues: a plain chat, whole. A code session or a
 * background run is refused: the server writes those itself, and they are continued in the web app.
 */
export async function chatToContinue(ref: string | undefined): Promise<ChatRecord> {
  const picked = pickChat(await apiJson<ChatSummary[]>("/chat/history?summary=1"), ref);
  if (picked.kind && picked.kind !== "chat") {
    throw new Error(`"${picked.title}" is a ${KIND_MARK[picked.kind] ?? picked.kind} chat: continue it in the web app.`);
  }
  return apiJson<ChatRecord>(`/chat/history/${encodeURIComponent(picked.id)}`);
}

/** The chat in the list a session belongs to (`rye chat -s`), or null for a session only the CLI knows. */
export async function chatOfSession(sessionId: string): Promise<ChatSummary | null> {
  const chats = await apiJson<ChatSummary[]>("/chat/history?summary=1").catch(() => []);
  return chats.find((c) => c.sessionId === sessionId && (!c.kind || c.kind === "chat")) ?? null;
}

/** Agent id → name, for labelling stored replies. */
export async function agentNames(): Promise<Map<string, string>> {
  const list = await apiJson<AgentEntry[]>("/agents/").catch(() => []);
  return new Map(list.map((a) => [a.id, a.name]));
}

interface SearchHit {
  chatId: string;
  title: string;
  updatedAt: number;
  titleMatch: boolean;
  matches: Array<{ index: number; role: "user" | "assistant"; snippet: string; related?: boolean }>;
  matchCount: number;
  related?: boolean;
  missing?: string[];
}

interface AgentEntry {
  id: string;
  slug?: string;
  name: string;
}

const KIND_MARK: Record<string, string> = { code: "code", run: "task run" };

function marks(chat: ChatSummary): string {
  const parts: string[] = [];
  if (chat.pendingPrompt) parts.push(chalk.yellow("waiting for you"));
  else if (chat.unread) parts.push(chalk.blue("unread"));
  if (chat.kind && KIND_MARK[chat.kind]) parts.push(KIND_MARK[chat.kind]);
  return parts.length ? ` ${parts.join(" · ")}` : "";
}

/** A chat named by its id, its address (`/c/<id>`, a whole URL), or words of its title; none: the latest. */
export function pickChat(chats: readonly ChatSummary[], ref: string | undefined): ChatSummary {
  if (chats.length === 0) throw new Error("There are no chats yet.");
  const sorted = [...chats].sort((a, b) => b.updatedAt - a.updatedAt);
  const text = ref?.trim();
  if (!text) return sorted[0];
  const id = /\/c\/([^/?#\s]+)/.exec(text)?.[1] ?? text;
  const exact = chats.find((c) => c.id === id) ?? chats.find((c) => c.sessionId === id);
  if (exact) return exact;
  const prefixed = chats.filter((c) => c.id.startsWith(id));
  if (prefixed.length === 1) return prefixed[0];
  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  const titled = sorted.filter((c) => words.every((w) => c.title.toLowerCase().includes(w)));
  if (titled.length >= 1 && (titled.length === 1 || titled[0].title.toLowerCase() === text.toLowerCase())) return titled[0];
  if (titled.length > 1) {
    throw new Error(`"${text}" matches ${titled.length} chats:\n${titled.slice(0, 8).map((c) => `  ${c.id}  ${c.title}`).join("\n")}\nUse its id.`);
  }
  throw new Error(`No chat with the id or title "${text}". See rye chats.`);
}

const list = new Command("list")
  .alias("ls")
  .description("List chats, most recent first (the web app's sidebar).")
  .option("-n, --limit <n>", "how many", "20")
  .option("--json", "print them as JSON")
  .action(
    action(async (opts: { limit: string; json?: boolean }) => {
      const chats = await apiJson<ChatSummary[]>("/chat/history?summary=1");
      const shown = chats.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, Math.max(1, Number(opts.limit) || 20));
      if (opts.json) return printJson(shown);
      if (shown.length === 0) {
        console.log(chalk.dim("No chats yet."));
        return;
      }
      for (const c of shown) {
        console.log(`${chalk.bold(c.title || "Untitled")}${marks(c)}`);
        console.log(chalk.dim(`  ${c.id} · ${ago(c.updatedAt)} · ${c.messageCount} message${c.messageCount === 1 ? "" : "s"}`));
      }
      if (chats.length > shown.length) console.log(chalk.dim(`${chats.length - shown.length} more (--limit).`));
    }),
  );

const search = new Command("search")
  .description("Search chats by their words (and by meaning, when embeddings are on), as ⌘K does.")
  .argument("<words...>")
  .option("-n, --limit <n>", "how many chats", "10")
  .option("--json", "print the hits as JSON")
  .action(
    action(async (words: string[], opts: { limit: string; json?: boolean }) => {
      const q = words.join(" ");
      const { hits } = await apiJson<{ hits: SearchHit[] }>(`/chat/search?q=${encodeURIComponent(q)}&limit=${Math.min(50, Math.max(1, Number(opts.limit) || 10))}`);
      if (opts.json) return printJson(hits);
      if (hits.length === 0) {
        console.log(chalk.dim(`No chats match "${q}".`));
        return;
      }
      for (const hit of hits) {
        const note = hit.related ? " · related" : hit.missing?.length ? ` · without ${hit.missing.join(", ")}` : "";
        console.log(`${chalk.bold(hit.title || "Untitled")}${chalk.dim(` · ${hit.chatId} · ${ago(hit.updatedAt)}${note}`)}`);
        for (const m of hit.matches) {
          console.log(`  ${chalk.dim(`#${m.index} ${m.role === "user" ? "You" : "Reply"}:`)} ${m.snippet.replace(/\s+/g, " ").trim()}`);
        }
      }
    }),
  );

function speakerOf(message: RunMessage, agents: Map<string, string>): string {
  if (message.agentId) return agents.get(message.agentId) ?? message.agentId;
  return "Rye";
}

/** A chat's messages as the terminal draws a reply: steps on one line each, then the text. */
export function chatLines(messages: ChatRecord["messages"], titles: Map<string, string>, agents: Map<string, string>, from = 0): string[] {
  const out: string[] = [];
  const title = (name: string) => titles.get(name) ?? fallbackTitle(name);
  messages.forEach((m, i) => {
    if (i < from) return;
    if (m.role === "user") {
      if (m.kind === "continue") out.push(chalk.dim("  ↳ Continue"));
      else if (m.kind === "answer" || m.kind === "approval") out.push(chalk.dim(`  ↳ ${m.content}`));
      else {
        out.push(`${chalk.bold.green("You:")} ${m.content}`);
        for (const a of m.attachments ?? []) out.push(chalk.dim(`  📎 ${a.name}`));
      }
      return;
    }
    out.push(chalk.bold.blue(`${speakerOf(m, agents)}:`));
    const calls = m.turns?.length ? m.turns.flatMap((t) => t.toolCalls ?? []) : (m.toolCalls ?? []);
    for (const call of calls) {
      if (call.name === "ask_user_tool") continue;
      const gist = argsGist(call.args);
      out.push(`  ${chalk.cyan("●")} ${title(call.name)}${gist ? chalk.dim(` · ${gist}`) : ""}`);
      if (call.result !== undefined) {
        const { text, failed } = resultGist(call.result);
        out.push(failed ? chalk.red(`    ✗ ${text}`) : chalk.dim(`    ↳ ${text}`));
      }
    }
    if (m.content.trim()) out.push(m.content.trimEnd());
    if (m.meta?.status === "error" && m.meta.error) out.push(chalk.red(`Error: ${m.meta.error}`));
    else if (m.meta?.status === "stopped") out.push(chalk.yellow("Stopped."));
    if (m.paused) out.push(chalk.yellow("Paused at the tool-round limit."));
  });
  return out;
}

const show = new Command("show")
  .description("Print a chat: its messages, with each reply's steps on one line.")
  .argument("[chat...]", "its id, its address (/c/<id>), or words of its title; none: the latest chat")
  .option("-n, --last <n>", "only the last n messages", "20")
  .option("-a, --all", "every message")
  .option("--json", "print the chat as JSON")
  .action(
    action(async (words: string[], opts: { last: string; all?: boolean; json?: boolean }) => {
      const chats = await apiJson<ChatSummary[]>("/chat/history?summary=1");
      const picked = pickChat(chats, words.join(" "));
      const chat = await apiJson<ChatRecord>(`/chat/history/${encodeURIComponent(picked.id)}`);
      if (opts.json) return printJson(chat);
      const [titles, agentList] = await Promise.all([fetchToolTitles(), apiJson<AgentEntry[]>("/agents/").catch(() => [])]);
      const agents = new Map(agentList.map((a) => [a.id, a.name]));
      const from = opts.all ? 0 : Math.max(0, chat.messages.length - Math.max(1, Number(opts.last) || 20));
      console.log(chalk.bold(chat.title || "Untitled") + chalk.dim(` · ${chat.id} · ${ago(chat.updatedAt)}`));
      if (from > 0) console.log(chalk.dim(`${from} earlier message${from === 1 ? "" : "s"} (--all shows them)`));
      console.log();
      for (const line of chatLines(chat.messages, titles, agents, from)) console.log(line);
      if (chat.pendingPrompt) console.log(chalk.yellow(`\n? ${chat.pendingPrompt.question}`) + chalk.dim(` (waiting for you: rye chat --chat ${chat.id})`));
    }),
  );

export const chatsCommand = new Command("chats")
  .description("List, search and read chats (the web app's list). Continue one with rye chat --chat <id>.")
  .addCommand(list, { isDefault: true })
  .addCommand(search)
  .addCommand(show);
